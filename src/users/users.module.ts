import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { Profile } from './entities/profile.entity';
import { User } from './entities/user.entity';
import { UsersService } from './users.service';
import { UserStaffRole } from './entities/user-staff-role.entity';
import {
  PolicyStatusExportContributor,
  StaffRolesExportContributor,
} from './users-export-contributors';

@Module({
  imports: [TypeOrmModule.forFeature([User, Profile, UserStaffRole])],
  providers: [
    UsersService,
    PolicyStatusExportContributor,
    StaffRolesExportContributor,
  ],
  exports: [TypeOrmModule, UsersService],
})
export class UsersModule {}
